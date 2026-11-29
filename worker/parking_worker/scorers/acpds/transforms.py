# Vendored from https://github.com/martin-marek/parking-space-occupancy
# at commit 17da2c8b33055be8019483260f0efbcbdfda0478, file utils/transforms.py
# Copyright (c) 2021 Martin Marek. MIT License, see LICENSE in this directory.
# Local changes: kept only preprocess(); the training augmentations were dropped, and
# normalization runs in place to keep large photos inside the worker's memory.

import torch
import torchvision.transforms.functional as TF


def preprocess(image, res=None):
    """
    Resizes, normalizes, and converts image to float32.
    """
    # resize image to model input size
    if res is not None:
        image = TF.resize(image, res)

    # convert image to float, then normalize to the default torchvision values in place:
    # a 50 MP drone photo is 600 MB as float32, so each extra copy counts against the
    # worker's memory. Same arithmetic as T.Normalize: (x / 255 - mean) / std.
    image = image.to(torch.float32, copy=True).div_(255)
    mean = torch.tensor([0.485, 0.456, 0.406], dtype=torch.float32).view(3, 1, 1)
    std = torch.tensor([0.229, 0.224, 0.225], dtype=torch.float32).view(3, 1, 1)
    return image.sub_(mean).div_(std)
